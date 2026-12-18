// Where align-d listens (platform/ipc.ts): the Unix socket on macOS and Linux, the salted named pipe on Windows (PLAN
// D29). Windows is covered by fakes only (no Windows runner): a win32 listen uses a fake server object and never a real
// listen on a pipe name. Real sockets live under /tmp/align-mc-* (the macOS socket path limit rules out the longer OS
// temp folder). All homes, salts, folders and payloads in this file are SYNTHETIC.
import "./mc-support/no-network.ts";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import type http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isPrivateSocket } from "../../src/supervision/endpoint.ts";
import { PIPE_PREFIX, ensureIpcSalt, ipcEndpoint, isPrivateEndpoint, listenIpc, probeIpc } from "../../src/supervision/platform/ipc.ts";
import { permsFor } from "../../src/supervision/platform/perms.ts";
import { tmpDir } from "./helpers.ts";

const posixOnly = { skip: process.platform === "win32" ? "Unix sockets and mode bits are POSIX only (no Windows runner)" : false };
const PIPE_SHAPE = /^\\\\\.\\pipe\\align-supervise-[a-f0-9]{16}$/;
const SALT_A = "0123456789abcdef".repeat(4);
const SALT_B = "fedcba9876543210".repeat(4);
const UNSET = PIPE_PREFIX + "unset";
const IPC_SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src/supervision/platform/ipc.ts");

// Socket folders under /tmp, removed when the file finishes.
const sockDirs: string[] = [];
const servers: net.Server[] = [];
function sockDir(): string {
  const dir = fs.mkdtempSync("/tmp/align-mc-");
  sockDirs.push(dir);
  return dir;
}
after(async () => {
  for (const s of servers) if (s.listening) await new Promise<void>((resolve) => s.close(() => resolve()));
  for (const d of sockDirs) fs.rmSync(d, { recursive: true, force: true });
});

/** A net server listening on a Unix socket path (the path is left as Node made it). */
async function rawListen(p: string): Promise<net.Server> {
  const s = net.createServer((c) => c.end());
  servers.push(s);
  await new Promise<void>((resolve) => s.listen(p, resolve));
  return s;
}

/** A socket file at p with nothing listening, as an unclean stop leaves it. libuv removes the path on close, so the
 *  socket is moved aside first and moved back after the server is closed. */
async function staleSocket(p: string): Promise<void> {
  const side = p + ".aside";
  const s = await rawListen(p);
  fs.renameSync(p, side);
  await new Promise<void>((resolve) => s.close(() => resolve()));
  fs.renameSync(side, p);
}

/** A home folder for the win32 salt cases, with ipc-salt written when salt is given. */
function saltHome(salt?: string): string {
  const home = tmpDir("align-mc-ipc-");
  if (salt !== undefined) fs.writeFileSync(path.join(home, "ipc-salt"), salt, { mode: 0o600 });
  return home;
}
/** The win32 name for a home and salt: the home's real path as Windows stores it, folded to lower case (PLAN D29). */
const nameKey = (home: string): string => fs.realpathSync.native(home).toLowerCase();
const pipeFor = (key: string, salt: string): string => PIPE_PREFIX + crypto.createHash("sha256").update(key + "\0" + salt).digest("hex").slice(0, 16);
const expectedPipe = (home: string, salt: string): string => pipeFor(nameKey(home), salt);
/** Temp files createSalt writes before linking: ipc-salt.<pid>.<12 hex>.tmp */
const SALT_TEMP = /^ipc-salt\.\d+\.[a-f0-9]{12}\.tmp$/;

const FS_CALLS = ["lstatSync", "statSync", "existsSync", "accessSync", "readFileSync", "realpathSync", "openSync", "writeFileSync",
  "mkdirSync", "readdirSync", "chmodSync", "unlinkSync", "rmSync", "linkSync", "renameSync"] as const;
/** Spies on every fs call the module could make (realpathSync.native included); the spies call through. */
function spyFs(t: test.TestContext): () => Record<string, number> {
  const native = t.mock.method(fs.realpathSync, "native");
  const spies = FS_CALLS.map((name) => [name, t.mock.method(fs, name)] as const);
  return () => ({ ...Object.fromEntries(spies.map(([name, spy]) => [name, spy.mock.callCount()])), "realpathSync.native": native.mock.callCount() });
}
const noCalls = { ...Object.fromEntries(FS_CALLS.map((name) => [name, 0])), "realpathSync.native": 0 };

test("ipcEndpoint on darwin and linux is path.join(home, 'supervise.sock') for a home that does not exist, with no file system call", (t) => {
  const counts = spyFs(t);
  for (const home of ["/synthetic/missing/.align-local", "/tmp/align-mc-never-made/home", "relative/synthetic/home"]) {
    for (const platform of ["darwin", "linux"] as const) {
      assert.equal(ipcEndpoint(home, platform), path.join(home, "supervise.sock"), `${platform} ${home}`);
      assert.equal(ipcEndpoint(home, platform, { create: true }), path.join(home, "supervise.sock"), `${platform} create ${home}`);
    }
  }
  assert.deepEqual(counts(), noCalls);
});

test("ipcEndpoint on win32 with a salt file gives the 16 hex pipe shape, stable across calls", () => {
  const home = saltHome(SALT_A);
  const first = ipcEndpoint(home, "win32");
  assert.match(first, PIPE_SHAPE);
  assert.equal(first, expectedPipe(home, SALT_A), "sha256 of the real home, a NUL byte and the salt, first 16 hex");
  for (let i = 0; i < 5; i++) assert.equal(ipcEndpoint(home, "win32"), first);
  assert.equal(ipcEndpoint(home, "win32", { create: true }), first, "create keeps an existing salt");
  assert.equal(fs.readFileSync(path.join(home, "ipc-salt"), "utf8"), SALT_A, "the salt file is untouched");
  assert.ok(first.startsWith("\\\\.\\pipe\\align-supervise-"));
  assert.equal(first.length, PIPE_PREFIX.length + 16);
});

test("ipcEndpoint on win32 changes with the salt and with the home", () => {
  const a = saltHome(SALT_A);
  const b = saltHome(SALT_A);
  const nameA = ipcEndpoint(a, "win32");
  assert.notEqual(ipcEndpoint(b, "win32"), nameA, "a different home with the same salt gives a different name");
  fs.writeFileSync(path.join(a, "ipc-salt"), SALT_B);
  const nameB = ipcEndpoint(a, "win32");
  assert.match(nameB, PIPE_SHAPE);
  assert.notEqual(nameB, nameA, "a different salt gives a different name");
  assert.equal(nameB, expectedPipe(a, SALT_B));
});

test("ipcEndpoint on win32 uses the real path of the home, so a link or a trailing '.' gives the same name", posixOnly, () => {
  const home = saltHome(SALT_A);
  const link = path.join(tmpDir("align-mc-ipc-"), "home-link");
  fs.symlinkSync(home, link);
  assert.equal(ipcEndpoint(link, "win32"), ipcEndpoint(home, "win32"));
  assert.equal(ipcEndpoint(home + path.sep + ".", "win32"), ipcEndpoint(home, "win32"));
});

test("ipcEndpoint on win32 gives one name for Windows spellings that differ only in letter case", (t) => {
  // A fake Windows home: the salt file is served by fs spies, and realpathSync.native fails as it does for a path this
  // host cannot open, so only the case fold can make the spellings agree.
  const stat = { isFile: () => true, size: SALT_A.length } as fs.Stats;
  t.mock.method(fs, "lstatSync", () => stat);
  t.mock.method(fs, "readFileSync", () => SALT_A);
  const native = t.mock.method(fs.realpathSync, "native", () => {
    throw Object.assign(new Error("synthetic ENOENT"), { code: "ENOENT" });
  });
  const spellings = ["C:\\Users\\SampleUser\\.align-local", "c:\\users\\sampleuser\\.align-local", "C:\\USERS\\SAMPLEUSER\\.ALIGN-LOCAL"];
  const names = spellings.map((home) => ipcEndpoint(home, "win32"));
  assert.match(names[0], PIPE_SHAPE);
  assert.deepEqual(new Set(names).size, 1, names.join(" "));
  assert.equal(names[0], pipeFor("c:\\users\\sampleuser\\.align-local", SALT_A));
  assert.equal(native.mock.callCount(), 3, "the native real path is asked for each time");

  // When the native real path works, its answer (the stored spelling, an 8.3 short name expanded) is what counts.
  native.mock.mockImplementation(() => "C:\\Users\\SampleUser\\.align-local");
  assert.equal(ipcEndpoint("C:\\Users\\SAMPLE~1\\.align-local", "win32"), names[0]);
});

test("ipcEndpoint on win32 gives one name for case spellings of a real folder on a case-insensitive file system", (t) => {
  const root = tmpDir("align-mc-ipc-");
  const home = path.join(root, "SampleHome");
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, "ipc-salt"), SALT_A, { mode: 0o600 });
  const lower = path.join(root, "samplehome");
  if (!fs.existsSync(lower)) return t.skip("this temp folder is on a case-sensitive file system");
  const want = ipcEndpoint(home, "win32");
  assert.equal(want, expectedPipe(home, SALT_A));
  assert.equal(ipcEndpoint(lower, "win32"), want);
  assert.equal(ipcEndpoint(path.join(root, "SAMPLEHOME"), "win32"), want);
});

test("ipcEndpoint on win32 accepts one trailing newline after the salt", () => {
  const plain = saltHome(SALT_A);
  const withNewline = saltHome(SALT_A + "\n");
  assert.equal(ipcEndpoint(withNewline, "win32"), expectedPipe(withNewline, SALT_A));
  assert.notEqual(ipcEndpoint(withNewline, "win32"), ipcEndpoint(plain, "win32"), "the home still counts");
});

test("ipcEndpoint on win32 without a salt returns the unset name and creates nothing (create defaults to false)", () => {
  const home = saltHome();
  assert.equal(ipcEndpoint(home, "win32"), UNSET);
  assert.equal(ipcEndpoint(home, "win32", { create: false }), UNSET);
  assert.equal(fs.existsSync(path.join(home, "ipc-salt")), false);
  assert.equal(ipcEndpoint("/synthetic/missing/.align-local", "win32"), UNSET, "a missing home");
  assert.equal(ipcEndpoint("C:\\Users\\sampleuser\\.align-local", "win32"), UNSET, "a Windows home with no salt on this host");
  assert.equal(isPrivateEndpoint(UNSET, "win32"), false, "no client accepts the unset name");
});

test("ipcEndpoint on win32 fails closed on a salt it cannot use and never replaces it", () => {
  const cases: [string, (file: string) => void][] = [
    ["uppercase hex", (f) => fs.writeFileSync(f, SALT_A.toUpperCase())],
    ["63 hex", (f) => fs.writeFileSync(f, SALT_A.slice(1))],
    ["65 hex", (f) => fs.writeFileSync(f, SALT_A + "0")],
    ["empty", (f) => fs.writeFileSync(f, "")],
    ["spaces around", (f) => fs.writeFileSync(f, ` ${SALT_A} `)],
    ["two newlines", (f) => fs.writeFileSync(f, SALT_A + "\n\n")],
    ["oversized", (f) => fs.writeFileSync(f, SALT_A + "\n" + "#".repeat(200))],
    ["a folder", (f) => fs.mkdirSync(f)],
  ];
  if (process.platform !== "win32") cases.push(["a link to a good salt", (f) => {
    const target = path.join(tmpDir("align-mc-ipc-"), "elsewhere");
    fs.writeFileSync(target, SALT_A);
    fs.symlinkSync(target, f);
  }]);
  for (const [name, plant] of cases) {
    const home = saltHome();
    const file = path.join(home, "ipc-salt");
    plant(file);
    const before = fs.lstatSync(file);
    const content = before.isFile() ? fs.readFileSync(file, "utf8") : null;
    assert.equal(ipcEndpoint(home, "win32"), UNSET, name);
    assert.equal(ipcEndpoint(home, "win32", { create: true }), UNSET, `${name}, create`);
    const now = fs.lstatSync(file);
    assert.equal(now.ino, before.ino, `${name}: the file is not replaced`);
    if (content !== null) assert.equal(fs.readFileSync(file, "utf8"), content, `${name}: the file is not rewritten`);
  }
});

test("a salt file larger than 128 bytes is never read; one of 128 bytes is read and judged by its text", (t) => {
  // The padding after the salt would fail the hex check anyway, so only the read count shows the size cap ran: without
  // it every win32 hook client would read the whole file on every call.
  const over = saltHome(SALT_A + "\n" + "#".repeat(200));
  const overFile = path.join(over, "ipc-salt");
  const atCap = saltHome(SALT_A + "\n" + "#".repeat(128 - SALT_A.length - 1));
  const atCapFile = path.join(atCap, "ipc-salt");
  assert.equal(fs.statSync(atCapFile).size, 128);
  const reads = t.mock.method(fs, "readFileSync");
  const readsOf = (file: string) => reads.mock.calls.filter((c) => c.arguments[0] === file).length;
  assert.equal(ipcEndpoint(over, "win32"), UNSET);
  assert.equal(ipcEndpoint(over, "win32", { create: true }), UNSET);
  assert.throws(() => ensureIpcSalt(over, { secureFile: () => assert.fail("nothing to secure") }), {
    message: `Align could not use the file ${overFile}: it is larger than a salt. Align does not replace this file; remove it, then run align supervise install again.`,
  });
  assert.equal(readsOf(overFile), 0, "a file over the cap is never read");
  assert.equal(ipcEndpoint(atCap, "win32"), UNSET);
  assert.equal(readsOf(atCapFile), 1, "a file at the cap is read, then refused for its text");
});

/** The one exclusive open createSalt made: a private temp file next to ipc-salt, then linked to it. */
function assertTempThenLink(opens: { mock: { calls: { arguments: unknown[] }[] } }, links: { mock: { calls: { arguments: unknown[] }[] } }, file: string): void {
  assert.equal(opens.mock.calls.length, 1);
  const [temp, flag, mode] = opens.mock.calls[0].arguments as [string, string, number];
  assert.equal(path.dirname(temp), path.dirname(file));
  assert.match(path.basename(temp), SALT_TEMP);
  assert.deepEqual([flag, mode], ["wx", 0o600], "exclusive create, 0600");
  assert.deepEqual(links.mock.calls.map((c) => c.arguments), [[temp, file]], "ipc-salt appears only once it is complete");
  assert.equal(fs.existsSync(temp), false, "the temp file is removed");
}

test("ipcEndpoint on win32 with create makes a 64 hex salt once, exclusively and 0600, then reuses it", (t) => {
  const home = saltHome();
  const opens = t.mock.method(fs, "openSync");
  const links = t.mock.method(fs, "linkSync");
  const name = ipcEndpoint(home, "win32", { create: true });
  assert.match(name, PIPE_SHAPE);
  const file = path.join(home, "ipc-salt");
  const salt = fs.readFileSync(file, "utf8");
  assert.match(salt, /^[a-f0-9]{64}$/);
  assert.equal(name, expectedPipe(home, salt));
  assertTempThenLink(opens, links, file);
  assert.deepEqual(fs.readdirSync(home), ["ipc-salt"], "nothing else is left in the home");
  if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(ipcEndpoint(home, "win32", { create: true }), name);
  assert.equal(ipcEndpoint(home, "win32"), name);
  assert.equal(fs.readFileSync(file, "utf8"), salt);
  assert.equal(ipcEndpoint(path.join(home, "missing-child"), "win32", { create: true }), UNSET, "a home that does not exist is not created");
  assert.equal(fs.existsSync(path.join(home, "missing-child")), false);
});

test("ensureIpcSalt writes 64 hex once, calls secureFile once per call, and returns the same value without rewriting", (t) => {
  const home = saltHome();
  const file = path.join(home, "ipc-salt");
  const secured: string[] = [];
  const perms = { secureFile: (f: string) => void secured.push(f) };
  const writes = t.mock.method(fs, "writeFileSync");
  const opens = t.mock.method(fs, "openSync");
  const links = t.mock.method(fs, "linkSync");
  const salt = ensureIpcSalt(home, perms);
  assert.match(salt, /^[a-f0-9]{64}$/);
  assert.equal(fs.readFileSync(file, "utf8"), salt);
  assert.deepEqual(secured, [file]);
  assert.equal(writes.mock.callCount(), 1);
  assertTempThenLink(opens, links, file);
  if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const before = fs.statSync(file);

  assert.equal(ensureIpcSalt(home, perms), salt, "never rotated");
  assert.equal(writes.mock.callCount(), 1, "the second call writes nothing");
  assert.deepEqual(secured, [file, file]);
  const now = fs.statSync(file);
  assert.equal(now.ino, before.ino);
  assert.equal(now.mtimeMs, before.mtimeMs);
  assert.equal(ipcEndpoint(home, "win32"), expectedPipe(home, salt), "the pipe name comes from the salt ensureIpcSalt made");
});

test("ensureIpcSalt with permsFor('darwin') leaves the salt 0600 and tightens a salt that was widened", posixOnly, () => {
  const home = saltHome();
  const file = path.join(home, "ipc-salt");
  const perms = permsFor("darwin");
  const salt = ensureIpcSalt(home, perms);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  fs.chmodSync(file, 0o644);
  assert.equal(ensureIpcSalt(home, perms), salt);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(file, "utf8"), salt);
});

test("ensureIpcSalt keeps an existing good salt (with or without a trailing newline)", () => {
  for (const text of [SALT_B, SALT_B + "\n"]) {
    const home = saltHome(text);
    let secured = 0;
    assert.equal(ensureIpcSalt(home, { secureFile: () => void secured++ }), SALT_B);
    assert.equal(secured, 1);
    assert.equal(fs.readFileSync(path.join(home, "ipc-salt"), "utf8"), text);
  }
});

test("ensureIpcSalt throws a plain error for a salt it cannot use, leaves the file alone and secures nothing", () => {
  for (const bad of ["not hex at all", SALT_A.toUpperCase(), SALT_A.slice(2), ""]) {
    const home = saltHome(bad);
    let secured = 0;
    assert.throws(() => ensureIpcSalt(home, { secureFile: () => void secured++ }), (err: Error) => {
      // A new salt means a new pipe name, and only install rewrites the custom adapter shim that holds the old one, so
      // the advice is install, never only "start Align again".
      assert.match(err.message, /^Align could not use the file .*ipc-salt: it does not hold 64 lowercase hex digits\. Align does not replace this file; remove it, then run align supervise install again\.$/);
      assert.doesNotMatch(err.message, /start Align again/);
      assert.doesNotMatch(err.message, /[\u2013\u2014]/);
      return true;
    }, JSON.stringify(bad));
    assert.equal(secured, 0);
    assert.equal(fs.readFileSync(path.join(home, "ipc-salt"), "utf8"), bad);
  }
  const missing = path.join(saltHome(), "not-made");
  assert.throws(() => ensureIpcSalt(missing, { secureFile: () => assert.fail("nothing to secure") }), (err: Error) => {
    // Nothing was made, so the advice is about the folder, never "remove it".
    assert.equal(err.message, `Align could not make the file ${path.join(missing, "ipc-salt")}: creating it failed (ENOENT). Check that the folder exists and that you can write to it, then run align supervise install again.`);
    return true;
  });
  assert.equal(fs.existsSync(missing), false, "ensureIpcSalt does not create the home");
});

test("ensureIpcSalt removes a salt file it created but could not write", (t) => {
  const home = saltHome();
  const file = path.join(home, "ipc-salt");
  t.mock.method(fs, "writeFileSync", () => {
    throw Object.assign(new Error("synthetic disk full"), { code: "ENOSPC" });
  });
  assert.throws(() => ensureIpcSalt(home, { secureFile: () => assert.fail("nothing to secure") }), (err: Error) => {
    assert.match(err.message, /^Align could not make the file .*ipc-salt: writing it failed \(ENOSPC\)\. Check that the folder exists/);
    assert.doesNotMatch(err.message, /remove it/, "there is no file to remove");
    return true;
  });
  assert.equal(fs.existsSync(file), false, "no empty salt is left behind");
  assert.equal(ipcEndpoint(home, "win32", { create: true }), UNSET, "ipcEndpoint fails closed the same way and never throws");
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(fs.readdirSync(home), [], "no temp file is left behind either");
});

test("two creators at once agree on one salt, and a reader in between never sees an empty salt file", (t) => {
  const home = saltHome();
  const file = path.join(home, "ipc-salt");
  const realWrite = fs.writeFileSync;
  const perms = { secureFile: () => {} };
  let between: { endpoint?: string; salt?: string; err?: unknown } | null = null;
  // While the first creator is writing its salt, a second ensureIpcSalt and a hook client's ipcEndpoint run.
  t.mock.method(fs, "writeFileSync", function (this: unknown, ...args: Parameters<typeof fs.writeFileSync>) {
    if (!between) {
      between = {};
      between.endpoint = ipcEndpoint(home, "win32");
      try {
        between.salt = ensureIpcSalt(home, perms);
      } catch (err) {
        between.err = err;
      }
    }
    return realWrite.apply(fs, args);
  });
  const first = ensureIpcSalt(home, perms);
  assert.ok(between);
  const seen = between as { endpoint?: string; salt?: string; err?: unknown };
  assert.equal(seen.err, undefined, `the second creator must not be told the salt is bad: ${String((seen.err as Error)?.message)}`);
  assert.equal(seen.endpoint, UNSET, "a reader before any salt exists gets the unset name, not a bad-salt error");
  assert.match(seen.salt ?? "", /^[a-f0-9]{64}$/);
  assert.equal(first, seen.salt, "both creators return the salt that was linked first");
  assert.equal(fs.readFileSync(file, "utf8"), first);
  assert.deepEqual(fs.readdirSync(home), ["ipc-salt"], "both temp files are removed");
});

test("on a file system without hard links the salt is written in place", (t) => {
  const home = saltHome();
  const file = path.join(home, "ipc-salt");
  t.mock.method(fs, "linkSync", () => {
    throw Object.assign(new Error("synthetic: hard links not supported"), { code: "EPERM" });
  });
  const salt = ensureIpcSalt(home, { secureFile: () => {} });
  assert.match(salt, /^[a-f0-9]{64}$/);
  assert.equal(fs.readFileSync(file, "utf8"), salt);
  assert.deepEqual(fs.readdirSync(home), ["ipc-salt"]);
  assert.equal(ensureIpcSalt(home, { secureFile: () => {} }), salt, "and kept after that");
});

test("isPrivateEndpoint on win32 accepts only the exact Align pipe shape, with no file system call", (t) => {
  const counts = spyFs(t);
  assert.equal(isPrivateEndpoint(PIPE_PREFIX + "0123456789abcdef", "win32"), true);
  assert.equal(isPrivateEndpoint("\\\\.\\pipe\\align-supervise-a1b2c3d4e5f60789", "win32"), true);
  for (const bad of [
    "\\\\.\\pipe\\other",
    "\\\\server\\pipe\\align-supervise-0123456789abcdef",
    "\\\\?\\pipe\\align-supervise-0123456789abcdef",
    PIPE_PREFIX + "0123456789ABCDEF",
    PIPE_PREFIX + "0123456789abcde",
    PIPE_PREFIX + "0123456789abcdef0",
    PIPE_PREFIX + "0123456789abcdeg",
    PIPE_PREFIX + "0123456789abcdef\n",
    PIPE_PREFIX + "unset",
    "\\\\.\\pipe\\align-supervise-",
    "/tmp/align-mc-synthetic/supervise.sock",
    "/synthetic/.align-local/supervise.sock",
    "C:\\Users\\sampleuser\\.align-local\\supervise.sock",
    "",
  ]) {
    assert.equal(isPrivateEndpoint(bad, "win32"), false, JSON.stringify(bad));
  }
  assert.deepEqual(counts(), noCalls);
});

test("isPrivateEndpoint on darwin and linux gives isPrivateSocket's answer: a 0600 socket true, 0666 false, a regular file false", posixOnly, async () => {
  const dir = sockDir();
  const sock = path.join(dir, "supervise.sock");
  await rawListen(sock);
  const check = (p: string, want: boolean, label: string) => {
    for (const platform of ["darwin", "linux"] as const) assert.equal(isPrivateEndpoint(p, platform), want, `${label} on ${platform}`);
    assert.equal(isPrivateEndpoint(p), want, `${label} on this host`);
    assert.equal(isPrivateSocket(p), want, `${label}: isPrivateSocket agrees`);
  };
  fs.chmodSync(sock, 0o600);
  check(sock, true, "0600 socket");
  fs.chmodSync(sock, 0o666);
  check(sock, false, "0666 socket");
  fs.chmodSync(sock, 0o640);
  check(sock, false, "0640 socket");
  const file = path.join(dir, "plain-file");
  fs.writeFileSync(file, "synthetic", { mode: 0o600 });
  check(file, false, "regular file");
  check(path.join(dir, "missing.sock"), false, "missing path");
  check(PIPE_PREFIX + "0123456789abcdef", false, "a pipe name on a POSIX host");
});

test("listenIpc on POSIX listens and leaves the socket 0600", posixOnly, async (t) => {
  const sock = path.join(sockDir(), "supervise.sock");
  const server = net.createServer((c) => c.end());
  servers.push(server);
  const old = process.umask(0o022);
  t.after(() => process.umask(old));
  await listenIpc(server as unknown as http.Server, sock, process.platform);
  assert.equal(server.listening, true);
  assert.equal(fs.lstatSync(sock).isSocket(), true);
  assert.equal(fs.lstatSync(sock).mode & 0o777, 0o600);
  assert.equal(isPrivateEndpoint(sock), true);
  assert.equal(await probeIpc(sock), "listening");
});

test("listenIpc on POSIX replaces a stale socket left by an unclean stop", posixOnly, async () => {
  const sock = path.join(sockDir(), "supervise.sock");
  await staleSocket(sock);
  assert.equal(fs.lstatSync(sock).isSocket(), true);
  assert.equal(await probeIpc(sock), "stale");
  const server = net.createServer((c) => c.end());
  servers.push(server);
  await listenIpc(server as unknown as http.Server, sock, process.platform);
  assert.equal(server.listening, true);
  assert.equal(fs.lstatSync(sock).mode & 0o777, 0o600);
  assert.equal(await probeIpc(sock), "listening");
});

test("listenIpc on POSIX refuses a live socket with 'Supervision is already running at <path>' and leaves it serving", posixOnly, async () => {
  const sock = path.join(sockDir(), "supervise.sock");
  const first = net.createServer((c) => c.end());
  servers.push(first);
  await listenIpc(first as unknown as http.Server, sock, process.platform);
  const second = net.createServer();
  servers.push(second);
  await assert.rejects(listenIpc(second as unknown as http.Server, sock, process.platform), { message: `Supervision is already running at ${sock}` });
  assert.equal(second.listening, false);
  assert.equal(await probeIpc(sock), "listening", "the first server still answers");
});

test("listenIpc on POSIX refuses a path that is not a socket and leaves it alone", posixOnly, async () => {
  const dir = sockDir();
  const file = path.join(dir, "supervise.sock");
  fs.writeFileSync(file, "synthetic content", { mode: 0o600 });
  const folder = path.join(dir, "folder.sock");
  fs.mkdirSync(folder);
  for (const p of [file, folder]) {
    const server = net.createServer();
    servers.push(server);
    await assert.rejects(listenIpc(server as unknown as http.Server, p, process.platform), { message: `Refusing to replace non-supervision socket path ${p}` });
    assert.equal(server.listening, false);
  }
  assert.equal(fs.readFileSync(file, "utf8"), "synthetic content");
  assert.equal(fs.statSync(folder).isDirectory(), true);
});

/** A stand-in for http.Server on win32: records listen calls and either calls back or emits the given error. */
class FakeServer extends EventEmitter {
  listened: string[] = [];
  failWith: NodeJS.ErrnoException | null = null;
  listen(p: string, cb: () => void): this {
    this.listened.push(p);
    const fail = this.failWith;
    queueMicrotask(() => (fail ? this.emit("error", fail) : cb()));
    return this;
  }
}
const asServer = (f: FakeServer): http.Server => f as unknown as http.Server;
const errno = (code: string): NodeJS.ErrnoException => Object.assign(new Error(`synthetic ${code}`), { code });

test("listenIpc on win32 listens on the pipe with no lstat, unlink or chmod", async (t) => {
  const counts = spyFs(t);
  const pipe = PIPE_PREFIX + "0123456789abcdef";
  const fake = new FakeServer();
  await listenIpc(asServer(fake), pipe, "win32");
  assert.deepEqual(fake.listened, [pipe]);
  assert.equal(fake.listenerCount("error"), 0, "the error listener is removed after listening");
  assert.deepEqual(counts(), noCalls);
});

test("listenIpc on win32 turns EADDRINUSE into 'Supervision is already running at <pipe>' and passes other errors on", async (t) => {
  const counts = spyFs(t);
  const pipe = PIPE_PREFIX + "a1b2c3d4e5f60789";
  const busy = new FakeServer();
  busy.failWith = errno("EADDRINUSE");
  await assert.rejects(listenIpc(asServer(busy), pipe, "win32"), (err: Error) => {
    assert.equal(err.message, `Supervision is already running at ${pipe}`);
    assert.equal((err.cause as NodeJS.ErrnoException).code, "EADDRINUSE");
    return true;
  });
  const denied = new FakeServer();
  const eacces = errno("EACCES");
  denied.failWith = eacces;
  await assert.rejects(listenIpc(asServer(denied), pipe, "win32"), (err: unknown) => err === eacces);
  assert.deepEqual(counts(), noCalls);
});

test("listenIpc on win32 refuses the unset name with a message that names the missing salt file", async (t) => {
  const counts = spyFs(t);
  const fake = new FakeServer();
  await assert.rejects(listenIpc(asServer(fake), UNSET, "win32"), (err: Error) => {
    assert.equal(err.message, "Align has no pipe name to listen on yet: the ipc-salt file in its home folder is missing or cannot be used. Run align supervise install, or start Align again.");
    assert.doesNotMatch(err.message, /did not make|[\u2013\u2014]/);
    return true;
  });
  assert.deepEqual(fake.listened, []);
  assert.deepEqual(counts(), noCalls);
});

test("an endpoint computed before ensureIpcSalt is the unset name; computed after, it is the one listenIpc accepts", async () => {
  const home = saltHome();
  const before = ipcEndpoint(home, "win32");
  assert.equal(before, UNSET);
  const salt = ensureIpcSalt(home, { secureFile: () => {} });
  const after = ipcEndpoint(home, "win32");
  assert.equal(after, expectedPipe(home, salt));
  const fake = new FakeServer();
  await listenIpc(asServer(fake), after, "win32");
  assert.deepEqual(fake.listened, [after]);
  await assert.rejects(listenIpc(asServer(new FakeServer()), before, "win32"), /no pipe name to listen on yet/);
});

test("listenIpc on win32 refuses a pipe name Align did not make and never calls listen", async (t) => {
  const counts = spyFs(t);
  for (const bad of ["\\\\.\\pipe\\other", "\\\\server\\pipe\\align-supervise-0123456789abcdef", "C:\\Users\\sampleuser\\.align-local\\supervise.sock"]) {
    const fake = new FakeServer();
    await assert.rejects(listenIpc(asServer(fake), bad, "win32"), { message: `Refusing to listen on a pipe name Align did not make: ${bad}` });
    assert.deepEqual(fake.listened, [], bad);
  }
  assert.deepEqual(counts(), noCalls);
});

test("probeIpc answers listening, absent and stale on real sockets", posixOnly, async () => {
  const dir = sockDir();
  const live = path.join(dir, "live.sock");
  await rawListen(live);
  const stale = path.join(dir, "stale.sock");
  await staleSocket(stale);
  assert.equal(await probeIpc(live), "listening");
  assert.equal(await probeIpc(path.join(dir, "missing.sock")), "absent");
  assert.equal(await probeIpc(stale), "stale");
  assert.equal(await probeIpc(path.join(dir, "missing-dir", "x.sock")), "absent");
});

/** A stand-in for the socket net.createConnection returns: never connects, records its time limit and destroy calls. */
class FakeProbe extends EventEmitter {
  limits: number[] = [];
  onTimeout: (() => void) | null = null;
  destroyed = 0;
  setTimeout(ms: number, cb: () => void): this {
    this.limits.push(ms);
    this.onTimeout = cb;
    return this;
  }
  destroy(): this {
    this.destroyed++;
    return this;
  }
}

test("probeIpc gives up with 'error' when the time limit passes, and uses 500 ms for a limit that is not a positive number", async (t) => {
  const probes: FakeProbe[] = [];
  t.mock.method(net, "createConnection", () => {
    const p = new FakeProbe();
    probes.push(p);
    return p;
  });
  const cases: [number, number][] = [[0, 500], [-1, 500], [Number.NaN, 500], [Number.POSITIVE_INFINITY, 500], [Number.NEGATIVE_INFINITY, 500], [1, 1], [250, 250], [1500, 1500]];
  for (const [given, used] of cases) {
    const answer = probeIpc("/tmp/align-mc-synthetic/supervise.sock", given);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const p = probes.at(-1)!;
    assert.deepEqual(p.limits, [used], `time limit for ${given}`);
    assert.ok(p.onTimeout, "a time limit is always set");
    p.onTimeout!();
    assert.equal(await answer, "error", `${given}: the time running out is an error`);
    assert.equal(p.destroyed, 1, "the probe is destroyed");
  }
  assert.equal(probes.length, cases.length);
});

test("probeIpc answers 'absent' for a Windows pipe name Align did not make, without connecting", async (t) => {
  const connect = t.mock.method(net, "createConnection", () => {
    throw new Error("a probe must not connect to this name");
  });
  for (const name of [UNSET, "\\\\.\\pipe\\other", "\\\\server\\pipe\\align-supervise-0123456789abcdef", PIPE_PREFIX + "0123456789ABCDEF"]) {
    assert.equal(await probeIpc(name), "absent", name);
  }
  assert.equal(connect.mock.callCount(), 0);
  assert.equal(await probeIpc(undefined as unknown as string), "error", "a non-string endpoint");
  connect.mock.mockImplementation(() => new FakeProbe());
  const pending = probeIpc(PIPE_PREFIX + "0123456789abcdef", 10_000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(connect.mock.callCount(), 1, "Align's own pipe shape is probed");
  const p = connect.mock.calls[0].result as unknown as FakeProbe;
  p.emit("error", Object.assign(new Error("synthetic"), { code: "ENOENT" }));
  assert.equal(await pending, "absent");
});

test("probeIpc never hangs or throws for a time limit that is not a positive number", posixOnly, async () => {
  const dir = sockDir();
  const live = path.join(dir, "live.sock");
  await rawListen(live);
  for (const ms of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(await probeIpc(path.join(dir, "missing.sock"), ms), "absent", String(ms));
    assert.equal(await probeIpc(live, ms), "listening", String(ms));
  }
  const answers = new Set(["listening", "absent", "stale", "error"]);
  assert.ok(answers.has(await probeIpc("")), "an empty endpoint still gets an answer");
  const file = path.join(dir, "plain-file");
  fs.writeFileSync(file, "synthetic");
  assert.ok(["stale", "error"].includes(await probeIpc(file)), "a regular file is never reported as listening or absent");
});

/** The module specifiers a source text loads: static import and export-from lines, and every import( call. */
function loadedModules(src: string): { staticSpecs: string[]; dynamicCalls: string[]; problems: string[] } {
  const staticSpecs = [...src.matchAll(/^\s*(?:import|export)\s+(?:type\s+)?(?:[^;'"]*?\s+from\s+)?["']([^"']+)["']/gm)].map((m) => m[1]);
  const dynamicCalls = [...src.matchAll(/\bimport\s*\(([^)]*)\)/g)].map((m) => m[1].trim());
  const problems: string[] = [];
  for (const arg of dynamicCalls) if (!/^["'][^"'`]+["']$/.test(arg)) problems.push(`import(${arg}) does not take a plain string`);
  for (const [re, what] of [[/\brequire\s*\(/, "require("], [/\bcreateRequire\b/, "createRequire"], [/\bmodule\.require\b/, "module.require"],
    [/\bprocess\.mainModule\b/, "process.mainModule"], [/\bprocess\.binding\b/, "process.binding"]] as const) {
    if (re.test(src)) problems.push(what);
  }
  return { staticSpecs, dynamicCalls: dynamicCalls.map((a) => a.replace(/^["']|["']$/g, "")), problems };
}

test("the import scan catches re-exports, createRequire and computed import()", () => {
  const base = fs.readFileSync(IPC_SRC, "utf8");
  const scan = (extra: string) => {
    const r = loadedModules(base + "\n" + extra);
    return r.problems.length > 0 || r.staticSpecs.some((s) => !/^node:[a-z_/]+$/.test(s)) || r.dynamicCalls.some((s) => s !== "node:net");
  };
  assert.equal(scan(""), false, "ipc.ts as it is passes");
  for (const extra of [
    'export { layout } from "../paths.ts";',
    'export * from "../endpoint.ts";',
    'export type { Endpoint } from "../endpoint.ts";',
    'import { createRequire } from "node:module";\nconst load = createRequire(import.meta.url);',
    "async function f() { return import(`../paths.ts`); }",
    'async function f(m: string) { return import(m); }',
    'async function f() { return import("../paths.ts"); }',
    'const x = module.require("../paths.ts");',
    'import { layout } from "../paths.ts";',
  ]) {
    assert.equal(scan(extra), true, extra);
  }
});

test("ipc.ts imports only node: builtins, and node:net only lazily inside a function", () => {
  const src = fs.readFileSync(IPC_SRC, "utf8");
  const { staticSpecs, dynamicCalls, problems } = loadedModules(src);
  assert.deepEqual(problems, []);
  assert.ok(staticSpecs.length >= 3, "the scan finds the import lines");
  for (const spec of staticSpecs) assert.match(spec, /^node:[a-z_/]+$/, `static import or re-export ${spec}`);
  assert.equal(staticSpecs.includes("node:net"), false, "node:net is not imported at the top");
  assert.ok(dynamicCalls.length >= 1);
  for (const spec of dynamicCalls) assert.equal(spec, "node:net", `dynamic import ${spec}`);
  for (const line of src.split("\n")) {
    if (/\bimport\s*\(/.test(line)) assert.match(line, /^\s+/, "every dynamic import sits inside a function body");
  }
});

test("ipc.ts text has no em or en dashes", () => {
  assert.doesNotMatch(fs.readFileSync(IPC_SRC, "utf8"), /[\u2013\u2014]/);
});

const notRoot = { skip: process.platform === "win32" ? "mode bits are POSIX only (no Windows runner)" : process.getuid?.() === 0 ? "root reads a 0000 file anyway" : false };

test("an ipc-salt that cannot be read is never replaced: the unset name, and ensureIpcSalt says to remove it", notRoot, (t) => {
  // A read error other than ENOENT must not count as "no salt": that would have createSalt link twice, fail with
  // EEXIST both times and report the file as removed while it is still there, and the "remove it" advice would be lost.
  const home = saltHome(SALT_A);
  const file = path.join(home, "ipc-salt");
  fs.chmodSync(file, 0o000);
  t.after(() => fs.chmodSync(file, 0o600));
  const before = fs.lstatSync(file);
  assert.equal(ipcEndpoint(home, "win32"), UNSET);
  assert.equal(ipcEndpoint(home, "win32", { create: true }), UNSET);
  let secured = 0;
  assert.throws(() => ensureIpcSalt(home, { secureFile: () => void secured++ }), (err: Error) => {
    assert.equal(err.message, `Align could not use the file ${file}: it could not be read (EACCES). Align does not replace this file; remove it, then run align supervise install again.`);
    return true;
  });
  assert.equal(secured, 0);
  const now = fs.lstatSync(file);
  assert.equal(now.ino, before.ino, "the file is not replaced");
  assert.equal(now.mode & 0o777, 0, "the file is not changed");
  assert.deepEqual(fs.readdirSync(home).filter((name) => SALT_TEMP.test(name)), [], "no temp file is left");
  fs.chmodSync(file, 0o600);
  assert.equal(fs.readFileSync(file, "utf8"), SALT_A, "the salt is still the one that was there");
});
