// Permission port (platform/perms.ts) for darwin, linux and win32. The win32 port only ever sees an injected run that
// records argv and throws on anything unexpected, or the default run with child_process.execFileSync replaced by a
// recording mock, so no real icacls runs. The win32 real-path and link checks run against a fake Windows file system
// (fs.realpathSync.native, fs.lstatSync and fs.readdirSync replaced for Windows paths only); POSIX cases use temp
// folders only. One case starts this same Node binary with a one-line script, only to capture the exact error object
// execFileSync throws for a failing program.
// All users, domains, homes, folders and payloads in this file are SYNTHETIC.
import "./mc-support/no-network.ts";
import { mcChildEnv } from "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import child_process from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { permsFor, systemProgramPath, type RunSync } from "../../src/supervision/platform/perms.ts";
import { ensureHome, lockFile } from "../../src/supervision/paths.ts";
import { tmpDir } from "./helpers.ts";

const posixOnly = { skip: process.platform === "win32" ? "mode bits are POSIX only (no Windows runner)" : false };
const WIN_HOME = "C:\\Users\\sampleuser\\.align-local";
const ICACLS_ARGS = [WIN_HOME, "/inheritance:r", "/grant:r", "SYNTH\\sampleuser:(OI)(CI)F", "/T", "/Q"];

/** A run that records every call and throws unless the call is exactly the expected icacls argv. */
function strictRun(expected: readonly unknown[] | null = null): { run: RunSync; calls: [string, string[]][] } {
  const calls: [string, string[]][] = [];
  const run: RunSync = (cmd, args) => {
    calls.push([cmd, [...args]]);
    if (!expected || cmd !== "icacls" || JSON.stringify(args) !== JSON.stringify(expected)) {
      throw new Error(`unexpected program in a test: ${cmd} ${JSON.stringify(args)}`);
    }
  };
  return { run, calls };
}

const modeOf = (p: string): number => fs.statSync(p).mode & 0o777;

test("win32 secureHomeAcl runs icacls once with the exact argv and reports ok", () => {
  const { run, calls } = strictRun(ICACLS_ARGS);
  const perms = permsFor("win32", run, { USERNAME: "sampleuser", USERDOMAIN: "SYNTH" });
  assert.deepEqual(perms.secureHomeAcl(WIN_HOME), { ok: true, message: null });
  assert.deepEqual(calls, [["icacls", ICACLS_ARGS]]);
});

test("win32 reads USERNAME and USERDOMAIN without regard to case, as Windows does", () => {
  const { run, calls } = strictRun(ICACLS_ARGS);
  const perms = permsFor("win32", run, { username: "sampleuser", UserDomain: "SYNTH" });
  assert.deepEqual(perms.secureHomeAcl(WIN_HOME), { ok: true, message: null });
  assert.equal(calls.length, 1);
});

test("win32 refuses without USERNAME or USERDOMAIN and runs nothing", () => {
  for (const env of [{ USERDOMAIN: "SYNTH" }, { USERNAME: "", USERDOMAIN: "SYNTH" }, { USERNAME: "sampleuser" }, { USERNAME: "sampleuser", USERDOMAIN: "" }, {}]) {
    const { run, calls } = strictRun(ICACLS_ARGS);
    const out = permsFor("win32", run, env).secureHomeAcl(WIN_HOME);
    assert.equal(out.ok, false, JSON.stringify(env));
    assert.match(out.message ?? "", env.USERNAME ? /USERDOMAIN is not set/ : /USERNAME is not set/);
    assert.equal(calls.length, 0, `no program runs for ${JSON.stringify(env)}`);
  }
});

test("win32 refuses an account name with a character Windows does not allow, and a home that is not a Windows path", () => {
  for (const env of [{ USERNAME: "sample:user", USERDOMAIN: "SYNTH" }, { USERNAME: "sampleuser", USERDOMAIN: "SYN\\TH" },
    { USERNAME: "sample\nuser", USERDOMAIN: "SYNTH" }, { USERNAME: "sampleuser", USERDOMAIN: "SYNTH,Everyone" }]) {
    const { run, calls } = strictRun(ICACLS_ARGS);
    const out = permsFor("win32", run, env).secureHomeAcl(WIN_HOME);
    assert.equal(out.ok, false, JSON.stringify(env));
    assert.match(out.message ?? "", /character Windows does not allow/);
    assert.equal(calls.length, 0, JSON.stringify(env));
  }
  for (const home of [
    "", "/synthetic/home", "-T", "relative\\home",
    // Root-relative: read on the drive of icacls' working folder (System32's drive), not the one the caller meant.
    "\\Users\\sampleuser\\.align-local",
    // Drive-relative, device paths and the NT object prefix.
    "C:relative\\home", "\\\\?\\C:\\Users\\sampleuser\\.align-local", "\\\\.\\C:\\Users\\sampleuser\\.align-local",
    "\\??\\C:\\Users\\sampleuser\\.align-local",
    // Device paths with no drive letter (so no ":" to catch them): a long UNC path and the object namespace.
    "\\\\?\\UNC\\server\\share\\align-home", "\\\\.\\GLOBALROOT\\Device\\synthetic\\align-home",
    // icacls wildcards, a data stream, quotes and a control character never name one plain folder.
    "C:\\Users\\sampleuser\\*", "C:\\Users\\sampleuser\\.align-?", "C:\\Users\\sampleuser\\.align-local:stream",
    "C:\\Users\\\"sampleuser\\.align-local", "C:\\Users\\sampleuser\\.align-local\n",
  ]) {
    const { run, calls } = strictRun(ICACLS_ARGS);
    const out = permsFor("win32", run, { USERNAME: "sampleuser", USERDOMAIN: "SYNTH" }).secureHomeAcl(home);
    assert.equal(out.ok, false, home);
    assert.match(out.message ?? "", /not a full Windows path/, JSON.stringify(home));
    assert.equal(calls.length, 0, home);
  }
});

/** A run that records every icacls call and accepts it when the argv is the pinned grant for that home. */
function grantRun(): { run: RunSync; homes: string[] } {
  const homes: string[] = [];
  const run: RunSync = (cmd, args) => {
    assert.equal(cmd, "icacls");
    assert.deepEqual(args.slice(1), ICACLS_ARGS.slice(1));
    homes.push(args[0]);
  };
  return { run, homes };
}

test("win32 refuses a drive root, a share root, or a folder whose name ends in a dot or a space, and runs nothing", () => {
  const cases: [string, RegExp][] = [
    ["C:\\", /is a whole drive or share/],
    ["D:\\", /is a whole drive or share/],
    ["C:/", /is a whole drive or share/],
    ["C:\\Users\\sampleuser\\..\\..", /is a whole drive or share/],
    ["\\\\server\\share", /is a whole drive or share/],
    ["\\\\server\\share\\", /is a whole drive or share/],
    ["C:\\Users\\sampleuser.", /ends in a dot or a space/],
    ["C:\\Users\\sampleuser \\.align-local", /ends in a dot or a space/],
    ["C:\\Users\\sampleuser\\.align-local...", /ends in a dot or a space/],
  ];
  for (const [home, why] of cases) {
    const { run, homes } = grantRun();
    const out = permsFor("win32", run, ENV_OK).secureHomeAcl(home);
    assert.equal(out.ok, false, home);
    assert.match(out.message ?? "", why, home);
    assert.ok((out.message ?? "").startsWith(`Could not limit ${home} to the current user: `), home);
    assert.deepEqual(homes, [], `no program runs for ${home}`);
  }
});

/** A Windows environment with every folder secureHomeAcl guards (ENV_OK is declared further down, so the account is written out). */
const WIN_ENV = {
  USERNAME: "sampleuser",
  USERDOMAIN: "SYNTH",
  USERPROFILE: "C:\\Users\\sampleuser",
  APPDATA: "C:\\Users\\sampleuser\\AppData\\Roaming",
  localappdata: "C:\\Users\\sampleuser\\AppData\\Local",
  ProgramData: "C:\\ProgramData",
  ProgramFiles: "C:\\Program Files",
  "ProgramFiles(x86)": "C:\\Program Files (x86)",
  SystemRoot: "C:\\Windows",
};
test("win32 refuses the profile, AppData, ProgramData, Program Files and the Windows folder, a folder holding one, and one inside Program Files or Windows", () => {
  const refused: [string, RegExp][] = [
    ["C:\\Users\\sampleuser", /it is your user profile folder \(C:\\Users\\sampleuser\)/],
    ["c:\\users\\SAMPLEUSER\\", /it is your user profile folder/],
    ["C:\\Users", /it holds your user profile folder/],
    ["C:\\Users\\sampleuser\\AppData", /it holds your AppData\\Roaming folder/],
    ["C:\\Users\\sampleuser\\AppData\\Local", /it is your AppData\\Local folder/],
    ["C:\\Users\\sampleuser\\AppData\\Roaming\\", /it is your AppData\\Roaming folder/],
    ["C:\\ProgramData", /it is the ProgramData folder/],
    ["C:\\Program Files", /it is the Program Files folder/],
    ["C:\\Program Files\\Synthetic App", /it is inside the Program Files folder/],
    ["C:\\Program Files (x86)\\Synthetic App", /it is inside the Program Files \(x86\) folder/],
    ["C:\\Windows", /it is the Windows folder/],
    ["C:\\WINDOWS\\Temp\\align-local", /it is inside the Windows folder/],
  ];
  for (const [home, why] of refused) {
    const { run, homes } = grantRun();
    const out = permsFor("win32", run, WIN_ENV).secureHomeAcl(home);
    assert.equal(out.ok, false, home);
    assert.match(out.message ?? "", why, home);
    assert.match(out.message ?? "", /Align changes the access list only of a folder of its own\.$/, home);
    assert.deepEqual(homes, [], `no program runs for ${home}`);
  }
  // Folders of Align's own, including the default home inside the profile and a folder inside LocalAppData.
  for (const home of [WIN_HOME, "C:\\Users\\sampleuser\\AppData\\Local\\Align", "D:\\align-home", "\\\\server\\share\\align-home",
    "C:/Users/sampleuser/.align-local", "C:\\Windows-synthetic\\home", "C:\\ProgramData\\Align"]) {
    const { run, homes } = grantRun();
    assert.deepEqual(permsFor("win32", run, WIN_ENV).secureHomeAcl(home), { ok: true, message: null }, home);
    assert.deepEqual(homes, [home], "the home goes to icacls exactly as given");
  }
});

test("win32 guards the Windows folder even when SystemRoot is missing or not a plain drive path, and ignores other unusable values", () => {
  for (const env of [ENV_OK, { ...ENV_OK, SystemRoot: "Windows" }, { ...ENV_OK, SystemRoot: "\\\\server\\share\\Windows" }]) {
    const { run, homes } = grantRun();
    const out = permsFor("win32", run, env).secureHomeAcl("C:\\Windows\\System32\\align");
    assert.match(out.message ?? "", /it is inside the Windows folder \(C:\\Windows\)/, JSON.stringify(env));
    assert.deepEqual(homes, []);
  }
  const moved = grantRun();
  assert.equal(permsFor("win32", moved.run, { ...ENV_OK, systemroot: "D:\\WINNT" }).secureHomeAcl("D:\\WINNT\\align").ok, false);
  // A profile value that is not a full drive path, or is only a drive root, guards nothing beyond the root rule.
  for (const USERPROFILE of ["sampleuser", "C:\\", "\\Users\\sampleuser"]) {
    const { run, homes } = grantRun();
    assert.deepEqual(permsFor("win32", run, { ...ENV_OK, USERPROFILE }).secureHomeAcl(WIN_HOME), { ok: true, message: null }, USERPROFILE);
    assert.deepEqual(homes, [WIN_HOME]);
  }
});

const ENV_OK = { USERNAME: "sampleuser", USERDOMAIN: "SYNTH" };
const PREFIX = "Could not limit C:\\Users\\sampleuser\\.align-local to the current user: icacls failed: ";
const DENIED = "C:\\Users\\sampleuser\\.align-local\\locked.db: Access is denied.";
const SUMMARY = "Successfully processed 0 files; Failed processing 1 files";

/**
 * The error object execFileSync really throws for a program that writes a reason to stderr, a summary to stdout and
 * exits 5 (as icacls does when one file is denied). This same Node binary plays the failing program.
 */
function realExecFailure(): unknown {
  const script = "process.stderr.write(process.env.SYNTH_ERR); process.stdout.write(process.env.SYNTH_OUT); process.exit(5)";
  try {
    child_process.execFileSync(process.execPath, ["-e", script, "/inheritance:r", "/grant:r", "SYNTH\\sampleuser:(OI)(CI)F"], {
      stdio: "pipe",
      env: mcChildEnv({ ...process.env, SYNTH_ERR: `${DENIED}\r\n`, SYNTH_OUT: `${SUMMARY}\r\n` }),
    });
  } catch (err) {
    return err;
  }
  return assert.fail("the synthetic program was meant to fail");
}

test("win32 secureHomeAcl reports icacls' own reason and exit code from a real execFileSync failure, in one line", () => {
  const real = realExecFailure() as Error & { status: number; stderr: Buffer };
  // The shape this case relies on: the first message line only echoes the command; the reason is in stderr.
  assert.match(real.message.split("\n")[0], /^Command failed: /);
  assert.equal(real.status, 5);
  assert.ok(Buffer.isBuffer(real.stderr));
  const out = permsFor("win32", () => {
    throw real;
  }, ENV_OK).secureHomeAcl(WIN_HOME);
  assert.equal(out.ok, false);
  assert.equal(out.message, `${PREFIX}${DENIED} (exit code 5)`);
});

test("win32 secureHomeAcl falls back to stdout, then the message, then the code, and never throws", () => {
  const acl = (err: unknown) => permsFor("win32", () => {
    throw err;
  }, ENV_OK).secureHomeAcl(WIN_HOME);
  const shaped = (o: { stderr?: unknown; stdout?: unknown; status?: unknown; code?: unknown }, message: string) => Object.assign(new Error(message), o);
  const echo = `Command failed: icacls ${WIN_HOME} /inheritance:r /grant:r SYNTH\\sampleuser:(OI)(CI)F /T /Q`;
  const cases: [unknown, string][] = [
    // No stderr: the stdout summary.
    [shaped({ stderr: Buffer.from(""), stdout: Buffer.from(`\r\n${SUMMARY}\r\n`), status: 5 }, echo), `${SUMMARY} (exit code 5)`],
    // No output at all: the exit code alone, never the command echo.
    [shaped({ stderr: Buffer.from(""), stdout: Buffer.from(""), status: 2 }, echo), "it exited with code 2"],
    // A run that puts the reason only in its message, after the echo line.
    [new Error(`${echo}\nsynthetic: Access is denied.\r\n`), "synthetic: Access is denied."],
    // Spawn errors carry no output: their message says what happened.
    [shaped({ stderr: Buffer.from(""), status: null, code: "ETIMEDOUT" }, "spawnSync C:\\Windows\\System32\\icacls.exe ETIMEDOUT"), "spawnSync C:\\Windows\\System32\\icacls.exe ETIMEDOUT"],
    [shaped({ stderr: null, status: null, code: "ENOENT" }, "spawnSync C:\\Windows\\System32\\icacls.exe ENOENT"), "spawnSync C:\\Windows\\System32\\icacls.exe ENOENT"],
    [shaped({ code: "EPERM" }, ""), "EPERM"],
    ["synthetic non-error value", "synthetic non-error value"],
    [42, "unknown error"],
  ];
  for (const [err, why] of cases) {
    const out = acl(err);
    assert.equal(out.ok, false, why);
    assert.equal(out.message, PREFIX + why);
    assert.doesNotMatch(out.message ?? "", /[\x00-\x1f]|Command failed/);
  }
  // Control characters become spaces and the line is cut at 200 characters.
  const long = acl(shaped({ stderr: Buffer.from(`synthetic\x1b[31m ${"x".repeat(400)}`), status: 5 }, echo));
  const why = (long.message ?? "").slice(PREFIX.length);
  assert.equal(why.length, 200);
  assert.ok(why.endsWith("..."));
  assert.doesNotMatch(why, /\x1b/);
});

test("win32 secureHomeAcl keeps the reason to one plain line: no line or paragraph separators, no bidi or other format controls", () => {
  const acl = (stderr: string) => permsFor("win32", () => {
    throw Object.assign(new Error("Command failed: icacls"), { stderr: Buffer.from(stderr, "utf8"), status: 5 });
  }, ENV_OK).secureHomeAcl(WIN_HOME);
  // A file name an agent made in the home, built to show a second, fake line and to reorder the shown name.
  const planted = "C:\\Users\\sampleuser\\.align-local\\a\u2028Home limited to the current user.\u2029x\u202Etxt.exe\u2066y\u2069\u200Fz: Access is denied.";
  const out = acl(`${planted}\r\n`);
  assert.equal(out.ok, false);
  const why = (out.message ?? "").slice(PREFIX.length);
  assert.equal(why, "C:\\Users\\sampleuser\\.align-local\\a Home limited to the current user. xtxt.exeyz: Access is denied. (exit code 5)");
  assert.doesNotMatch(out.message ?? "", /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
  assert.equal((out.message ?? "").split(/\r\n|[\n\r\u0085\u2028\u2029]/).length, 1, "one line in any viewer");

  // The 200-character cut counts code points, so a character outside the Basic Multilingual Plane is never split.
  const astral = "\u{1D400}";
  const long = acl("x".repeat(190) + astral.repeat(20));
  const cut = (long.message ?? "").slice(PREFIX.length);
  assert.equal(Array.from(cut).length, 200);
  assert.ok(cut.endsWith("..."));
  assert.doesNotMatch(cut, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/, "no half of a surrogate pair is left");
  assert.equal(cut, "x".repeat(190) + astral.repeat(7) + "...");

  // A lone surrogate in a string reason becomes U+FFFD.
  const lone = permsFor("win32", () => {
    throw "synthetic \uD800 reason";
  }, ENV_OK).secureHomeAcl(WIN_HOME);
  assert.equal(lone.message, `${PREFIX}synthetic \uFFFD reason`);
});

test("win32 default run starts icacls by its full System32 path, with System32 as the working folder", (t) => {
  const exec = t.mock.method(child_process, "execFileSync", () => Buffer.from(""));
  const env = { ...ENV_OK, SystemRoot: "C:\\Windows" };
  assert.deepEqual(permsFor("win32", undefined, env).secureHomeAcl(WIN_HOME), { ok: true, message: null });
  assert.equal(exec.mock.callCount(), 1);
  const [file, args, opts] = exec.mock.calls[0].arguments as unknown as [string, string[], Record<string, unknown>];
  assert.equal(file, "C:\\Windows\\System32\\icacls.exe", "never the bare name, which Windows looks up in the current folder first");
  assert.deepEqual(args, ICACLS_ARGS);
  assert.deepEqual(opts, { cwd: "C:\\Windows\\System32", stdio: "pipe", timeout: 10_000, windowsHide: true });

  // A failure from the default run is reported like any other.
  exec.mock.mockImplementation(() => {
    throw Object.assign(new Error("Command failed: C:\\Windows\\System32\\icacls.exe"), { stderr: Buffer.from(`${DENIED}\r\n`), status: 5 });
  });
  assert.deepEqual(permsFor("win32", undefined, env).secureHomeAcl(WIN_HOME), { ok: false, message: `${PREFIX}${DENIED} (exit code 5)` });

  // The POSIX ports start no program at all.
  for (const platform of ["darwin", "linux"] as const) permsFor(platform, undefined, env).secureHomeAcl("/synthetic/home");
  assert.equal(exec.mock.callCount(), 2);
});

test("systemProgramPath uses SystemRoot only when it is a plain full drive path", () => {
  const cases: [NodeJS.ProcessEnv, string][] = [
    [{ SystemRoot: "C:\\Windows" }, "C:\\Windows\\System32\\icacls.exe"],
    [{ SystemRoot: "D:\\WINNT\\" }, "D:\\WINNT\\System32\\icacls.exe"],
    [{ systemroot: "E:\\Windows" }, "E:\\Windows\\System32\\icacls.exe"],
    [{}, "C:\\Windows\\System32\\icacls.exe"],
    [{ SystemRoot: "" }, "C:\\Windows\\System32\\icacls.exe"],
    [{ SystemRoot: "Windows" }, "C:\\Windows\\System32\\icacls.exe"],
    [{ SystemRoot: ".\\planted" }, "C:\\Windows\\System32\\icacls.exe"],
    [{ SystemRoot: "\\\\server\\share\\Windows" }, "C:\\Windows\\System32\\icacls.exe"],
    [{ SystemRoot: "C:\\Windows\\..\\Users\\sampleuser" }, "C:\\Windows\\System32\\icacls.exe"],
    [{ SystemRoot: "C:\\Win\"dows" }, "C:\\Windows\\System32\\icacls.exe"],
    [{ SystemRoot: "C:\\Windows:stream" }, "C:\\Windows\\System32\\icacls.exe"],
    [{ SystemRoot: "/synthetic/windows" }, "C:\\Windows\\System32\\icacls.exe"],
  ];
  for (const [env, want] of cases) assert.equal(systemProgramPath("icacls", env), want, JSON.stringify(env));
  assert.equal(systemProgramPath("rundll32.exe", {}), "C:\\Windows\\System32\\rundll32.exe");
  assert.equal(systemProgramPath("schtasks", { SystemRoot: "C:\\Windows" }), "C:\\Windows\\System32\\schtasks.exe");
  for (const bad of ["", ".\\icacls", "..\\icacls", "C:\\x\\icacls", "icacls /T", "sub/icacls", "\"icacls\""]) {
    assert.throws(() => systemProgramPath(bad, {}), /Not a bare Windows program name/, JSON.stringify(bad));
  }
});

test("win32 secureDir creates the folder without chmod, and secureFile changes nothing", (t) => {
  const chmod = t.mock.method(fs, "chmodSync");
  const { run, calls } = strictRun();
  const perms = permsFor("win32", run, { USERNAME: "sampleuser", USERDOMAIN: "SYNTH" });
  const dir = path.join(tmpDir("align-mc-perms-"), "approvals", "confirm");
  perms.secureDir(dir);
  assert.ok(fs.statSync(dir).isDirectory());
  perms.secureDir(dir);
  const file = path.join(dir, "state.db");
  fs.writeFileSync(file, "synthetic", { mode: 0o644 });
  const before = fs.statSync(file).mode;
  perms.secureFile(file);
  perms.secureFile(path.join(dir, "missing.json"));
  assert.equal(fs.statSync(file).mode, before);
  assert.equal(chmod.mock.callCount(), 0);
  assert.equal(calls.length, 0);
});

for (const platform of ["darwin", "linux"] as const) {
  test(`${platform} secureDir makes a 0700 folder and narrows an existing 0755 one`, posixOnly, (t) => {
    const { run, calls } = strictRun();
    const perms = permsFor(platform, run, { USERNAME: "sampleuser", USERDOMAIN: "SYNTH" });
    const root = tmpDir("align-mc-perms-");
    const fresh = path.join(root, "fresh", "nested");
    perms.secureDir(fresh);
    assert.equal(modeOf(fresh), 0o700);
    const wide = path.join(root, "wide");
    fs.mkdirSync(wide);
    fs.chmodSync(wide, 0o755);
    perms.secureDir(wide);
    assert.equal(modeOf(wide), 0o700);
    const chmod = t.mock.method(fs, "chmodSync");
    perms.secureDir(wide);
    assert.equal(chmod.mock.callCount(), 0, "a folder that is already 0700 is left alone");
    assert.equal(calls.length, 0);
  });

  test(`${platform} secureFile narrows a 0644 file to 0600, ignores a missing file and passes on other errors`, posixOnly, (t) => {
    const perms = permsFor(platform, strictRun().run);
    const root = tmpDir("align-mc-perms-");
    const file = path.join(root, "ipc-salt");
    fs.writeFileSync(file, "0".repeat(64));
    fs.chmodSync(file, 0o644);
    perms.secureFile(file);
    assert.equal(modeOf(file), 0o600);
    perms.secureFile(path.join(root, "missing"));
    assert.throws(() => perms.secureFile(path.join(file, "child")), { code: "ENOTDIR" });
    const chmod = t.mock.method(fs, "chmodSync");
    perms.secureFile(file);
    assert.equal(chmod.mock.callCount(), 0, "a file that is already 0600 is left alone");
  });

  test(`${platform} secureHomeAcl reports ok and runs nothing`, () => {
    const { run, calls } = strictRun();
    assert.deepEqual(permsFor(platform, run, {}).secureHomeAcl("/synthetic/home/.align-local"), { ok: true, message: null });
    assert.equal(calls.length, 0);
  });
}

test("the POSIX port leaves the same modes as paths.ts ensureHome and lockFile", posixOnly, () => {
  const perms = permsFor("linux", strictRun().run);
  const root = tmpDir("align-mc-perms-");
  for (const start of [0o755, 0o777, 0o711, 0o700]) {
    const a = path.join(root, `port-${start.toString(8)}`);
    const b = path.join(root, `paths-${start.toString(8)}`);
    for (const d of [a, b]) {
      fs.mkdirSync(d);
      fs.chmodSync(d, start);
    }
    perms.secureDir(a);
    ensureHome(b);
    assert.equal(modeOf(a), modeOf(b));
    const fa = path.join(a, "align.db");
    const fb = path.join(b, "align.db");
    for (const f of [fa, fb]) {
      fs.writeFileSync(f, "synthetic");
      fs.chmodSync(f, start & 0o666);
    }
    perms.secureFile(fa);
    lockFile(fb);
    assert.equal(modeOf(fa), modeOf(fb));
  }
});

test("any platform other than win32 uses the POSIX port: mode bits change and no program runs", posixOnly, () => {
  const { run, calls } = strictRun();
  for (const platform of ["freebsd", "openbsd", "sunos", "aix"] as const) {
    const perms = permsFor(platform, run, {});
    assert.deepEqual(perms.secureHomeAcl("/synthetic/home"), { ok: true, message: null });
    // A port that did nothing would pass the line above; only the modes show the POSIX port is in use.
    const root = tmpDir("align-mc-perms-");
    const dir = path.join(root, "home");
    fs.mkdirSync(dir);
    fs.chmodSync(dir, 0o755);
    perms.secureDir(dir);
    assert.equal(modeOf(dir), 0o700, platform);
    const file = path.join(dir, "ipc-salt");
    fs.writeFileSync(file, "0".repeat(64));
    fs.chmodSync(file, 0o644);
    perms.secureFile(file);
    assert.equal(modeOf(file), 0o600, platform);
  }
  assert.equal(calls.length, 0);
});

// Characters built by code point, so no literal separator or format character sits in this file.
const LS = String.fromCharCode(0x2028);
const PS = String.fromCharCode(0x2029);
const NEL = String.fromCharCode(0x85);
const RLO = String.fromCharCode(0x202e);
const LONE = String.fromCharCode(0xd800);

/** Whether text holds a control, format, line separator or paragraph separator character, or half a surrogate pair. */
function notPlain(text: string): boolean {
  return /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text) || Array.from(text).some((ch) => {
    const c = ch.codePointAt(0)!;
    return c >= 0xd800 && c <= 0xdfff;
  });
}

type FakeEntry = { kind: "dir" | "file" | "link"; nlink?: number; ino?: number; dev?: number };
const realLstatSync = fs.lstatSync;
const realReaddirSync = fs.readdirSync;
const realNative = fs.realpathSync.native;

/** A lookup key for a fake Windows path: lower case, no trailing backslash except on a drive root. */
const fakeKey = (p: string): string => (/^[A-Za-z]:\\$/.test(p) ? p : p.replace(/\\+$/, "")).toLowerCase();

/**
 * A fake Windows file system for the win32 checks, on any host. fs.realpathSync.native answers from `real` (keys read
 * without regard to case, as Windows does) or throws ENOENT, or the code in realThrows; fs.lstatSync and
 * fs.readdirSync serve `tree`, whose keys are full Windows paths. A path that is not a Windows path goes to the real
 * call, so the test runner keeps working.
 */
function fakeWindowsFs(t: test.TestContext, o: { real?: Record<string, string>; realThrows?: Record<string, string>; tree?: Record<string, FakeEntry>; readdirThrows?: Record<string, string> } = {}) {
  const isWin = (p: unknown): p is string => typeof p === "string" && /^(?:[A-Za-z]:\\|\\\\)/.test(p);
  const errno = (code: string, p: string) => Object.assign(new Error(`synthetic ${code}: ${p}`), { code });
  const real = new Map(Object.entries(o.real ?? {}).map(([k, v]) => [fakeKey(k), v]));
  const realThrows = new Map(Object.entries(o.realThrows ?? {}).map(([k, v]) => [fakeKey(k), v]));
  const tree = o.tree ?? {};
  const keys = Object.keys(tree);
  const order = new Map(keys.map((k, i) => [k, i]));
  const lstats: string[] = [];
  const realpaths: string[] = [];
  t.mock.method(fs.realpathSync, "native", ((p: string, opts?: unknown) => {
    if (!isWin(p)) return realNative(p, opts as never);
    realpaths.push(p);
    const thrown = realThrows.get(fakeKey(p));
    if (thrown) throw errno(thrown, p);
    const hit = real.get(fakeKey(p));
    if (hit) return hit;
    throw errno("ENOENT", p);
  }) as never);
  t.mock.method(fs, "lstatSync", ((p: string, opts?: { throwIfNoEntry?: boolean }) => {
    if (!isWin(p)) return realLstatSync(p, opts as never);
    lstats.push(p);
    const e = tree[p];
    if (!e) {
      if (opts?.throwIfNoEntry === false) return undefined;
      throw errno("ENOENT", p);
    }
    return {
      isSymbolicLink: () => e.kind === "link",
      isDirectory: () => e.kind === "dir",
      isFile: () => e.kind === "file",
      nlink: BigInt(e.nlink ?? 1),
      dev: BigInt(e.dev ?? 7),
      ino: BigInt(e.ino ?? 1000 + order.get(p)!),
    };
  }) as never);
  t.mock.method(fs, "readdirSync", ((p: string, opts?: unknown) => {
    if (!isWin(p)) return realReaddirSync(p, opts as never);
    const thrown = o.readdirThrows?.[p];
    if (thrown) throw errno(thrown, p);
    if (tree[p]?.kind !== "dir") throw errno("ENOENT", p);
    return keys.filter((k) => k !== p && path.win32.dirname(k) === p).map((k) => path.win32.basename(k));
  }) as never);
  return { lstats, realpaths };
}

/** Runs secureHomeAcl for home on the fake file system with an icacls run that accepts only the pinned grant. */
function aclOn(home: string, env: NodeJS.ProcessEnv = WIN_ENV): { out: { ok: boolean; message: string | null }; homes: string[] } {
  const { run, homes } = grantRun();
  return { out: permsFor("win32", run, env).secureHomeAcl(home), homes };
}

test("win32 compares real paths: an 8.3 short name, a subst drive or a junction onto a guarded folder is refused and nothing runs", (t) => {
  fakeWindowsFs(t, {
    real: {
      "C:\\Users\\SAMPLE~1": "C:\\Users\\sampleuser",
      "C:\\Users\\SAMPLE~1\\AppData": "C:\\Users\\sampleuser\\AppData",
      "C:\\Users\\SAMPLE~1\\.align-local": "C:\\Users\\sampleuser\\.align-local",
      "C:\\PROGRA~1": "C:\\Program Files",
      "C:\\PROGRA~3": "C:\\ProgramData",
      "P:\\sampleuser": "C:\\Users\\sampleuser",
      "D:\\align-home": "C:\\Users\\sampleuser",
      "E:\\link-to-root": "F:\\",
      "Z:\\align": "\\\\localhost\\C$\\Users\\sampleuser\\align",
      [WIN_HOME]: WIN_HOME,
    },
  });
  const refused: [string, RegExp][] = [
    ["C:\\Users\\SAMPLE~1", /: it is your user profile folder \(C:\\Users\\sampleuser\), and Align changes the access list only of a folder of its own\.$/],
    ["c:\\users\\sample~1\\", /: it is your user profile folder \(C:\\Users\\sampleuser\)/],
    ["C:\\Users\\SAMPLE~1\\AppData", /: it holds your AppData\\Roaming folder/],
    // The home does not exist yet; its parent's real path is Program Files.
    ["C:\\PROGRA~1\\Synthetic App", /: it is inside the Program Files folder \(C:\\Program Files\)/],
    ["C:\\PROGRA~3", /: it is the ProgramData folder/],
    // A subst drive and a junction whose real path is the profile.
    ["P:\\sampleuser", /: it is your user profile folder/],
    ["D:\\align-home", /: it is your user profile folder/],
    // The real path is held to the root and share rules as well.
    ["E:\\link-to-root", /: its real path is F:\\, and the folder is a whole drive or share, not a folder of its own\.$/],
    ["Z:\\align", /: its real path is \\\\localhost\\C\$\\Users\\sampleuser\\align, and it is on an administrative share \(\\\\localhost\\C\$\)/],
  ];
  for (const [home, why] of refused) {
    const { out, homes } = aclOn(home);
    assert.equal(out.ok, false, home);
    assert.ok((out.message ?? "").startsWith(`Could not limit ${home} to the current user: `), home);
    assert.match(out.message ?? "", why, home);
    assert.deepEqual(homes, [], `no program runs for ${home}`);
  }
  // A guarded folder whose environment value is itself a short name is compared by its real path too.
  const shortProfile = aclOn("C:\\Users\\sampleuser", { ...WIN_ENV, USERPROFILE: "C:\\Users\\SAMPLE~1" });
  assert.match(shortProfile.out.message ?? "", /: it is your user profile folder \(C:\\Users\\SAMPLE~1\)/);
  assert.deepEqual(shortProfile.homes, []);
  // The default home, written long or short, is a folder of Align's own; icacls gets it exactly as given.
  for (const home of [WIN_HOME, "C:\\Users\\SAMPLE~1\\.align-local"]) {
    const { out, homes } = aclOn(home);
    assert.deepEqual(out, { ok: true, message: null }, home);
    assert.deepEqual(homes, [home]);
  }
});

test("win32 refuses a short-name-shaped home whose real path cannot be looked up, and falls back to the text for any other", (t) => {
  fakeWindowsFs(t, { realThrows: { "C:\\Users\\SAMPLE~1\\x": "EACCES", "C:\\Users\\sampleuser\\x": "EACCES" } });
  const short = aclOn("C:\\Users\\SAMPLE~1\\x");
  assert.equal(short.out.ok, false);
  assert.match(short.out.message ?? "", /: a folder name in it looks like a short \(8\.3\) name, and Align could not look up the folder's full name\.$/);
  assert.deepEqual(short.homes, []);
  const plain = aclOn("C:\\Users\\sampleuser\\x");
  assert.deepEqual(plain.out, { ok: true, message: null });
  assert.deepEqual(plain.homes, ["C:\\Users\\sampleuser\\x"]);
});

test("win32 refuses a home on an administrative share or on a share of this computer, and allows other shares", (t) => {
  fakeWindowsFs(t);
  const env = { ...WIN_ENV, COMPUTERNAME: "SYNTH-PC" };
  const refused: [string, RegExp][] = [
    ["\\\\localhost\\C$\\Users\\sampleuser", /: it is on an administrative share \(\\\\localhost\\C\$\), and Align changes the access list only of a folder of its own\.$/],
    ["\\\\127.0.0.1\\c$\\Windows\\align", /: it is on an administrative share \(\\\\127\.0\.0\.1\\c\$\)/],
    ["\\\\fileserver\\ADMIN$\\align", /: it is on an administrative share \(\\\\fileserver\\ADMIN\$\)/],
    ["\\\\fileserver\\D$\\align", /: it is on an administrative share/],
    ["\\\\LOCALHOST\\Users\\sampleuser", /: it is on a share of this computer \(\\\\LOCALHOST\\Users\); give the folder's own path \(for example D:\\align-home\) instead\.$/],
    ["\\\\localhost.localdomain\\share\\align", /: it is on a share of this computer/],
    ["\\\\127.0.0.2\\share\\align", /: it is on a share of this computer/],
    ["\\\\0--1.ipv6-literal.net\\share\\align", /: it is on a share of this computer/],
    ["\\\\0-0-0-0-0-0-0-1.ipv6-literal.net\\share\\align", /: it is on a share of this computer/],
    ["\\\\synth-pc\\share\\align", /: it is on a share of this computer/],
    ["\\\\SYNTH-PC.corp.example.test\\share\\align", /: it is on a share of this computer/],
  ];
  for (const [home, why] of refused) {
    const { out, homes } = aclOn(home, env);
    assert.equal(out.ok, false, home);
    assert.match(out.message ?? "", why, home);
    assert.deepEqual(homes, [], `no program runs for ${home}`);
  }
  for (const home of ["\\\\server\\share\\align-home", "\\\\fileserver\\home$\\sampleuser\\align", "\\\\synth-pc-backup\\share\\align", "\\\\128.0.0.1\\share\\align"]) {
    const { out, homes } = aclOn(home, env);
    assert.deepEqual(out, { ok: true, message: null }, home);
    assert.deepEqual(homes, [home]);
  }
});

const LINK_HOME = "D:\\align-home";
/** A clean home: folders and files with one name each. */
const CLEAN_TREE: Record<string, FakeEntry> = {
  [LINK_HOME]: { kind: "dir" },
  [`${LINK_HOME}\\align.db`]: { kind: "file" },
  [`${LINK_HOME}\\updates`]: { kind: "dir" },
  [`${LINK_HOME}\\updates\\m1`]: { kind: "dir" },
  [`${LINK_HOME}\\updates\\m1\\report-jira.json`]: { kind: "file" },
};

test("win32 walks the whole home without following links before icacls runs, and runs it once when nothing links out", (t) => {
  const { lstats } = fakeWindowsFs(t, { tree: CLEAN_TREE });
  const { out, homes } = aclOn(LINK_HOME);
  assert.deepEqual(out, { ok: true, message: null });
  assert.deepEqual(homes, [LINK_HOME]);
  assert.deepEqual([...lstats].sort(), Object.keys(CLEAN_TREE).sort(), "every entry was looked at with lstat");
});

test("win32 refuses a home that is a link, is not a folder, or holds a link or junction at any depth, and runs nothing", (t) => {
  const cases: [Record<string, FakeEntry>, RegExp][] = [
    [{ [LINK_HOME]: { kind: "link" } }, /: the folder is itself a link or junction, and icacls would change the access list of what it points to\.$/],
    [{ [LINK_HOME]: { kind: "file" } }, /: it is not a folder\.$/],
    // A junction such as mklink /J <home>\cache C:\Users\sampleuser: Node's lstat reports it as a link.
    [{ ...CLEAN_TREE, [`${LINK_HOME}\\cache`]: { kind: "link" } }, /: it holds a link or junction \(cache\), and icacls would change the access list of what it points to\.$/],
    [{ ...CLEAN_TREE, [`${LINK_HOME}\\updates\\m1\\deep`]: { kind: "link" } }, /: it holds a link or junction \(updates\\m1\\deep\)/],
  ];
  for (const [tree, why] of cases) {
    t.mock.restoreAll();
    fakeWindowsFs(t, { tree });
    const { out, homes } = aclOn(LINK_HOME);
    assert.equal(out.ok, false, String(why));
    assert.match(out.message ?? "", why);
    assert.deepEqual(homes, [], `no program runs: ${why}`);
  }
});

test("win32 refuses a file whose hard link count is higher than its names inside the home; two names inside are fine", (t) => {
  const outside = { ...CLEAN_TREE, [`${LINK_HOME}\\ipc-salt`]: { kind: "file", nlink: 2, ino: 42 } as FakeEntry };
  fakeWindowsFs(t, { tree: outside });
  const refused = aclOn(LINK_HOME);
  assert.match(refused.out.message ?? "", /: the file ipc-salt has another name \(a hard link\) outside the folder, and icacls would change the access list both names share\.$/);
  assert.deepEqual(refused.homes, []);

  // A leftover ipc-salt temp file from a failed clean-up is the other name, inside the home.
  t.mock.restoreAll();
  fakeWindowsFs(t, { tree: { ...outside, [`${LINK_HOME}\\ipc-salt.4242.0123456789ab.tmp`]: { kind: "file", nlink: 2, ino: 42 } } });
  const inside = aclOn(LINK_HOME);
  assert.deepEqual(inside.out, { ok: true, message: null });
  assert.deepEqual(inside.homes, [LINK_HOME]);

  // The same file id on another volume is another file.
  t.mock.restoreAll();
  fakeWindowsFs(t, { tree: { ...outside, [`${LINK_HOME}\\other`]: { kind: "file", nlink: 2, ino: 42, dev: 8 } } });
  assert.equal(aclOn(LINK_HOME).out.ok, false);
});

test("win32 refuses a home it cannot read inside, skips a folder removed during the walk, and leaves a missing home to icacls", (t) => {
  fakeWindowsFs(t, { tree: CLEAN_TREE, readdirThrows: { [`${LINK_HOME}\\updates`]: "EACCES" } });
  const denied = aclOn(LINK_HOME);
  assert.match(denied.out.message ?? "", /: Align could not look inside updates in it \(EACCES\)\.$/);
  assert.deepEqual(denied.homes, []);

  t.mock.restoreAll();
  fakeWindowsFs(t, { tree: CLEAN_TREE, readdirThrows: { [LINK_HOME]: "EPERM" } });
  assert.match(aclOn(LINK_HOME).out.message ?? "", /: Align could not look inside the folder \(EPERM\)\.$/);

  t.mock.restoreAll();
  fakeWindowsFs(t, { tree: CLEAN_TREE, readdirThrows: { [`${LINK_HOME}\\updates`]: "ENOENT" } });
  assert.deepEqual(aclOn(LINK_HOME).out, { ok: true, message: null });

  t.mock.restoreAll();
  fakeWindowsFs(t, { tree: {} });
  const missing = aclOn(LINK_HOME);
  assert.deepEqual(missing.out, { ok: true, message: null });
  assert.deepEqual(missing.homes, [LINK_HOME], "icacls runs and reports a missing home itself");
});

test("win32 checks at most 50,000 entries for links and refuses a home with more", (t) => {
  const tree = (n: number): Record<string, FakeEntry> => {
    const out: Record<string, FakeEntry> = { [LINK_HOME]: { kind: "dir" } };
    for (let i = 0; i < n; i++) out[`${LINK_HOME}\\f${i}`] = { kind: "file" };
    return out;
  };
  fakeWindowsFs(t, { tree: tree(50_000) });
  assert.deepEqual(aclOn(LINK_HOME).out, { ok: true, message: null });
  t.mock.restoreAll();
  fakeWindowsFs(t, { tree: tree(50_001) });
  const over = aclOn(LINK_HOME);
  assert.match(over.out.message ?? "", /: it holds more than 50000 files and folders, so Align did not check them all for links\.$/);
  assert.deepEqual(over.homes, []);
});

test("win32 secureHomeAcl's whole message is one plain line, the home, quoted environment values and names inside the home included", (t) => {
  fakeWindowsFs(t, {
    tree: {
      [LINK_HOME]: { kind: "dir" },
      [`${LINK_HOME}\\a${LS}[align-d] home limited${PS}b${RLO}c`]: { kind: "link" },
    },
  });
  // A refused home with a line feed: the refusal message must not carry it.
  const lf = aclOn("C:\\Users\\sampleuser\\.align-local\n");
  assert.equal(lf.out.message, "Could not limit C:\\Users\\sampleuser\\.align-local  to the current user: the folder is not a full Windows path.");
  // A home NTFS allows, with a line separator, a C1 next-line control and a bidi override, whose icacls run fails.
  const forged = `C:\\data\\align${LS}[align-d] home limited to the current user${NEL}x${RLO}y${LONE}z`;
  const failing = permsFor("win32", () => {
    throw Object.assign(new Error("Command failed: icacls"), { stderr: Buffer.from("Access is denied.\r\n"), status: 5 });
  }, ENV_OK).secureHomeAcl(forged);
  const REPLACEMENT = String.fromCharCode(0xfffd);
  assert.equal(failing.message, `Could not limit C:\\data\\align [align-d] home limited to the current user xy${REPLACEMENT}z to the current user: icacls failed: Access is denied. (exit code 5)`);
  // A guarded folder whose environment value holds a C1 control is quoted in the refusal.
  const env = { ...WIN_ENV, USERPROFILE: `C:\\Users\\sample${NEL}user` };
  const quoted = aclOn(`C:\\Users\\sample${NEL}user`, env);
  assert.equal(quoted.out.message, "Could not limit C:\\Users\\sample user to the current user: it is your user profile folder (C:\\Users\\sample user), and Align changes the access list only of a folder of its own.");
  // A link name an agent made inside the home.
  const planted = aclOn(LINK_HOME);
  assert.equal(planted.out.message, "Could not limit D:\\align-home to the current user: it holds a link or junction (a [align-d] home limited bc), and icacls would change the access list of what it points to.");
  for (const message of [lf.out.message, failing.message, quoted.out.message, planted.out.message]) {
    assert.equal(notPlain(message ?? ""), false, JSON.stringify(message));
    assert.equal((message ?? "").split(/\r\n|[\n\r]/).length, 1);
  }
});
